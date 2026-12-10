// SPDX-License-Identifier: AGPL-3.0-only
//! P7.03 fuzz smoke: the short, deterministic run of the two fuzz targets inside `cargo test` (so K2 runs it). The
//! coverage-guided long runs are the cargo-fuzz targets in `backend/crates/mime/fuzz/` with the same oracle
//! (`tests/fuzz_oracle`); see docs/architecture/providers.md.
//!
//! Families from the rule file: malformed MIME/HTML/UTF-8, nested multipart, header injection, decompression-style
//! amplification. Bounds: [`fuzz_oracle::CASE_BOUND`] per case and a peak-RSS ceiling for the whole run.

mod fuzz_oracle;
mod support;

use std::time::Instant;

use fuzz_oracle::{Mutator, check_html, check_message, html_seeds, mime_seeds};
use mime::{AnomalyKind, Limits, parse};

/// Mutated cases per target in the short run.
const CASES: usize = 1500;

/// Peak resident memory of the whole test process after the run. The fuzz input cap is 1 MiB and the parse keeps
/// at most 8 MiB of text; 512 MiB leaves room for the test harness and still catches an amplification blow-up.
const RSS_BOUND_KIB: u64 = 512 * 1024;

#[test]
fn every_seed_satisfies_the_oracle() {
    for seed in mime_seeds() {
        check_message(&seed);
        check_html(&seed);
    }
    for seed in html_seeds() {
        check_html(&seed);
        let mut msg = b"Content-Type: text/html; charset=utf-8\r\n\r\n".to_vec();
        msg.extend_from_slice(&seed);
        check_message(&msg);
    }
}

#[test]
fn mutated_mime_satisfies_the_oracle_within_bounds() {
    let seeds = mime_seeds();
    let mut m = Mutator::new(0x7003_0001);
    let started = Instant::now();
    for i in 0..CASES {
        let base = &seeds[i % seeds.len()];
        let other = &seeds[(i * 7 + 3) % seeds.len()];
        let case = m.mutate(base, other);
        run_case("parse", i, &case, check_message);
    }
    eprintln!("{CASES} MIME cases in {:?}", started.elapsed());
    assert_peak_memory_bounded();
}

#[test]
fn mutated_html_satisfies_the_oracle_within_bounds() {
    let seeds = html_seeds();
    let mut m = Mutator::new(0x7003_0002);
    let started = Instant::now();
    for i in 0..CASES {
        let base = &seeds[i % seeds.len()];
        let other = &seeds[(i * 5 + 1) % seeds.len()];
        let case = m.mutate(base, other);
        run_case("sanitize", i, &case, check_html);
    }
    eprintln!("{CASES} HTML cases in {:?}", started.elapsed());
    assert_peak_memory_bounded();
}

#[test]
fn header_injection_never_yields_an_extra_field() {
    // Encoded words and quoted names that decode to CRLF + a new header field.
    let raw = b"From: =?utf-8?Q?a=0D=0ABcc:_x@evil.example?= <a@b.example>\r\n\
                To: <t@b.example>\r\n\
                Subject: =?utf-8?Q?hi=0D=0ABcc:_y@evil.example?= =?utf-8?B?DQpDYzogekBldmlsLmV4YW1wbGU=?=\r\n\
                \r\nbody\r\n";
    let msg = parse(raw, &Limits::default()).expect("parses");
    assert!(msg.headers.bcc.is_empty(), "an injected Bcc became a field");
    assert!(msg.headers.cc.is_empty(), "an injected Cc became a field");
    assert_eq!(msg.headers.from.len(), 1);
    assert_eq!(msg.headers.to.len(), 1);
    let subject = msg.headers.subject.as_deref().expect("subject");
    assert!(!subject.contains(['\r', '\n']), "subject spans lines");
    let name = msg.headers.from[0].name.as_deref().expect("display name");
    assert!(!name.contains(['\r', '\n']), "display name spans lines");
}

#[test]
fn nested_encoded_messages_stop_at_the_encoded_nesting_limit() {
    // Eight base64 levels of message/rfc822: only `max_encoded_nesting` levels are decoded and parsed.
    let seed = mime_seeds()
        .into_iter()
        .find(|s| {
            s.starts_with(b"Content-Type: message/rfc822\r\nContent-Transfer-Encoding: base64")
        })
        .expect("nested seed");
    let limits = Limits::default();
    let started = Instant::now();
    let msg = parse(&seed, &limits).expect("parses");
    assert!(started.elapsed() < fuzz_oracle::CASE_BOUND);
    let deepest = msg
        .attachments
        .iter()
        .map(|a| a.nested_depth)
        .chain(msg.body.iter().map(|p| p.nested_depth))
        .max()
        .unwrap_or(0);
    assert!(
        deepest <= limits.max_encoded_nesting,
        "decoded {deepest} encoded levels"
    );
    assert!(
        msg.body.iter().all(|p| !p.text.contains("innermost")),
        "the innermost message was decoded"
    );
    check_message(&seed);
}

#[test]
fn a_multipart_nesting_bomb_is_cut_and_reported() {
    let seed = &mime_seeds()[3];
    let limits = Limits::default();
    let msg = parse(seed, &limits).expect("parses");
    assert!(
        msg.anomalies
            .iter()
            .any(|a| a.kind == AnomalyKind::NestingLimit),
        "no nesting-limit anomaly for 64 levels"
    );
    check_message(seed);
}

/// Runs one case; on a failure, writes the input to `$MIME_FUZZ_ARTIFACTS/<target>-<case>` (when set) so it can
/// be replayed under the cargo-fuzz target, then fails with the case number only.
fn run_case(target: &str, i: usize, case: &[u8], check: fn(&[u8])) {
    if std::panic::catch_unwind(|| check(case)).is_err() {
        if let Some(dir) = std::env::var_os("MIME_FUZZ_ARTIFACTS") {
            let path = std::path::Path::new(&dir).join(format!("{target}-{i}"));
            std::fs::write(&path, case).expect("write the failing case");
        }
        panic!("{target} case {i} ({} bytes) failed", case.len());
    }
}

/// The process peak (VmHWM) after a run is at least the peak of that run, whatever else ran in parallel.
fn assert_peak_memory_bounded() {
    let Some(peak) = peak_rss_kib() else {
        panic!("/proc/self/status has no VmHWM: the memory bound cannot be measured on this host");
    };
    eprintln!("peak RSS {peak} KiB");
    assert!(
        peak < RSS_BOUND_KIB,
        "peak RSS {peak} KiB over {RSS_BOUND_KIB} KiB"
    );
}

fn peak_rss_kib() -> Option<u64> {
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    let line = status.lines().find(|l| l.starts_with("VmHWM:"))?;
    line.split_whitespace().nth(1)?.parse().ok()
}

/// Writes the hand-written seeds as the libFuzzer seed corpus: `MIME_FUZZ_CORPUS=<dir> cargo test -p mime --test
/// fuzz_smoke -- --ignored write_seed_corpus` → `<dir>/parse/*`, `<dir>/sanitize/*`.
#[test]
#[ignore = "tooling: writes the cargo-fuzz seed corpus when MIME_FUZZ_CORPUS is set"]
fn write_seed_corpus() {
    let dir = std::env::var_os("MIME_FUZZ_CORPUS").expect("set MIME_FUZZ_CORPUS");
    let root = std::path::Path::new(&dir);
    for (target, seeds) in [("parse", mime_seeds()), ("sanitize", html_seeds())] {
        std::fs::create_dir_all(root.join(target)).expect("create the corpus dir");
        for (i, seed) in seeds.iter().enumerate() {
            std::fs::write(root.join(target).join(format!("seed-{i:02}")), seed)
                .expect("write a seed");
        }
    }
}
