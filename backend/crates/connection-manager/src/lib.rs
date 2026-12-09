// SPDX-License-Identifier: AGPL-3.0-only
//! `connection-manager`: Long-lived provider connections, IDLE/poll scheduling, per-account limits, reconnect and backoff.
//!
//! Module boundary from blueprint §5.5 / §18.1 (docs/architecture/overview.md). Workspace skeleton
//! (P4.03); connections, leases and scheduling arrive with TODO P8.
//!
//! P5.08: [`credentials`] is the only place a mailbox credential is decrypted (I-10). This crate is the only one
//! that enables `storage`'s `vault-open` feature (`arch:check` ARCH-VAULT).

pub mod credentials;
