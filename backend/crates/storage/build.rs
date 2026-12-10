// SPDX-License-Identifier: AGPL-3.0-only
//! Rebuilds the crate when a file in `backend/migrations/` changes: `sqlx::migrate!` embeds them at compile time.

fn main() {
    println!("cargo:rerun-if-changed=../../migrations");
}
