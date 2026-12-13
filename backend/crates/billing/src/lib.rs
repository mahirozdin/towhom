// SPDX-License-Identifier: AGPL-3.0-only
//! `billing`: Credit ledger, purchase events, entitlements and quotas.
//!
//! Module boundary from blueprint §5.5 / §18.1 (docs/architecture/overview.md). Workspace skeleton
//! (P4.03). P5.13: [`quota`] — the one request-rate quota every surface (first-party UI, REST, MCP) passes
//! through in the shared service layer (I-11). P15.01: [`entitlements`] — the config-driven plan matrix and the
//! server-side resolution of an organization's plan. P15.02: [`ledger`] — the append-only credit ledger (reserve →
//! settle or release, hard cap, idempotent per key, serialized per organization). P15.03: [`subscription`] — the
//! subscription state machine from verified, deduplicated billing events plus reconciliation, with the fake-vendor
//! sandbox. P15.06: [`limits`] — subscription and trial grants, the one-per-organization AI trial, verified
//! top-ups and the over-limit mailbox grace (nothing deleted). P15.07: [`deployment`] — self-hosted (the default:
//! the local all-unlocked entitlement provider, no billing vendor call) versus official cloud; [`abuse`] — the
//! config-driven free-tier abuse controls (§14.1).

pub mod abuse;
pub mod deployment;
pub mod entitlements;
pub mod ledger;
pub mod limits;
pub mod quota;
pub mod subscription;
