// SPDX-License-Identifier: AGPL-3.0-only
//! Fuzz target `parse`: raw bytes → `mime::parse` → `extract_part` on every body part, checked by the shared
//! oracle (bounds, one-line headers, policy-conforming HTML, tiling segments, per-case time bound).
#![no_main]

#[path = "../../tests/fuzz_oracle/mod.rs"]
mod fuzz_oracle;
#[path = "../../tests/support/mod.rs"]
mod support;

libfuzzer_sys::fuzz_target!(|data: &[u8]| fuzz_oracle::check_message(data));
