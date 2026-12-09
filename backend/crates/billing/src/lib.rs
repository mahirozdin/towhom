// SPDX-License-Identifier: AGPL-3.0-only
//! `billing`: Credit ledger, purchase events, entitlements and quotas.
//!
//! Module boundary from blueprint §5.5 / §18.1 (docs/architecture/overview.md). Workspace skeleton
//! (P4.03). P5.13: [`quota`] — the one request-rate quota every surface (first-party UI, REST, MCP) passes
//! through in the shared service layer (I-11). Credits and entitlements arrive in P15.

pub mod quota;
