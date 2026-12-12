// SPDX-License-Identifier: AGPL-3.0-only
//! `connection-manager`: Long-lived provider connections, IDLE/poll scheduling, per-account limits, reconnect and backoff.
//!
//! Module boundary from blueprint §5.5 / §18.1 (docs/architecture/overview.md). Workspace skeleton (P4.03).
//!
//! P5.08: [`credentials`] is the only place a mailbox credential is decrypted (I-10). This crate is the only one
//! that enables `storage`'s `vault-open` feature (`arch:check` ARCH-VAULT).
//!
//! P13.04: [`byok`] — the only place a member's BYOK model key is decrypted, right before the AI call.
//!
//! P8.03 (ADR-0007): [`lease`] — account leases with fencing epochs (two workers never drive one mailbox);
//! [`limits`] — per-account and per-provider connection slots; [`breaker`] — per-provider circuit breakers;
//! [`schedule`] — push budget, poll queue and reconnect backoff.
//!
//! P8.05 (ADR-0009): [`oauth`] — XOAUTH2 access tokens from the vault with single-flight refresh, rotation, and
//! the reconnect / admin-consent / transient outcomes.

pub mod breaker;
pub mod byok;
pub mod credentials;
pub mod lease;
pub mod limits;
pub mod oauth;
pub mod schedule;
