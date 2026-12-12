// SPDX-License-Identifier: AGPL-3.0-only
//! `towhom-worker`: the worker process (connection manager, sync, decision engine client, events, AI) (blueprint §5.6).
//!
//! The sync wiring is the `worker` library (P8.14: lease claiming, per-account delta/reconcile, `mail.action`, backfill
//! and send hooks over a `Connector`). The IMAP/JMAP adapters, the production connector and the process
//! configuration are TODO P8.22; until then this entry point exits with a non-zero status so nothing mistakes it for
//! a working process.

fn main() {
    eprintln!("towhom-worker: provider connector not wired yet (TODO P8.22)");
    std::process::exit(1);
}
