// SPDX-License-Identifier: AGPL-3.0-only
//! Fuzz target `sanitize`: bytes → UTF-8 (lossy) → `mime::sanitize_html` and `extract_part`, checked by the shared
//! oracle (output re-parses to policy-conforming markup, size bound → simplified mode, per-case time bound).
#![no_main]

#[path = "../../tests/fuzz_oracle/mod.rs"]
mod fuzz_oracle;
#[path = "../../tests/support/mod.rs"]
mod support;

libfuzzer_sys::fuzz_target!(|data: &[u8]| fuzz_oracle::check_html(data));
