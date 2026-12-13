// SPDX-License-Identifier: AGPL-3.0-only
//! `billing`: Credit ledger, purchase events, entitlements and quotas.
//!
//! Module boundary from blueprint §5.5 / §18.1 (docs/architecture/overview.md). Workspace skeleton
//! (P4.03). P5.13: [`quota`] — the one request-rate quota every surface (first-party UI, REST, MCP) passes
//! through in the shared service layer (I-11). P15.01: [`entitlements`] — the config-driven plan matrix and the
//! server-side resolution of an organization's plan. Credits arrive in P15.02.

pub mod entitlements;
pub mod quota;
